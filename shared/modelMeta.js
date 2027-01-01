/**
 * 模型级知识库：每个模型家族的版本 / 发布时间 / 精度（官方口径）。
 * 只描述模型本身的事实，不含任何渠道信息；渠道定性与其问题清单在 channelMeta.js，两者不混写。
 * 数据截至 2026-11-30，来自当轮公开资料调研（官方公告 / HuggingFace / OpenRouter / 官方文档）；
 * bench = 权威参考分（官方页 / 权威榜单采集，各家口径不同，跨模型比分数仅供参考）；
 * 查不到的字段如实写「未查到 / 未公开」，不推断、不硬猜。
 */

// 匹配前剥离的渠道托管前缀：同一模型在不同渠道会被加私有前缀（模型家族与前缀无关）
const STRIP_PREFIXES = ['person-', 'sn-', 'gateway-', 'ms-'];

// 知识库条目：version 版本名 / released 发布时间 / precision 精度（官方口径）/ note 备注 / source 来源
const ENTRIES = {
    // ── DeepSeek ──
    'ds-v4f': {
        version: 'DeepSeek-V4-Flash（Preview）',
        released: '2026-04-24',
        precision: 'FP4+FP8 混合（开源权重）',
        note: 'V4 系预览版，284B-A13B，1M 上下文；vision-exp 实验视觉版已于 2026-09-10 下线',
        source: 'https://huggingface.co/deepseek-ai/DeepSeek-V4-Flash'
    },
    'ds-v4f-0731': {
        version: 'DeepSeek-V4-Flash-0731',
        released: '2026-07-31',
        precision: 'FP4+FP8 混合（开源权重）',
        note: '取代 Preview 的正式版，同结构 + DSpark 投机解码，284B-A13B',
        source: 'https://huggingface.co/deepseek-ai/DeepSeek-V4-Flash-0731'
    },
    'ds-v4p': {
        version: 'DeepSeek-V4-Pro（Preview）',
        released: '2026-04-24',
        precision: 'FP4+FP8 混合（开源权重）',
        note: '1.6T-A49B；2026-09 起官方 API 已逐步把 v4-pro 请求路由到 V4.1-Flash，属退场中型号；渠道若挂 GA 版（ds-v4p-0813）本条版本名仍显示 Preview，精度口径相同',
        source: 'https://huggingface.co/deepseek-ai/DeepSeek-V4-Pro'
    },
    'ds-v4p-0813': {
        version: 'DeepSeek-V4-Pro-0813',
        released: '2026-08-13',
        precision: 'FP4+FP8 混合（开源权重）',
        note: 'V4-Pro 正式版（GA），1.6T-A49B',
        source: 'https://api-docs.deepseek.com/zh-cn/news/news260813/'
    },
    'ds-v41f': {
        version: 'DeepSeek-V4.1-Flash',
        released: '2026-09-10',
        precision: 'FP4+FP8 混合（开源权重）',
        note: '官方 API 名 deepseek-flash；CED 架构原生多模态，552B 骨干 + 196B Engram；-economy/-max 非官方型号（max 是推理档位）',
        bench: { metric: 'DeepSWE v1.1', score: 74.2, unit: '%', source: 'https://huggingface.co/deepseek-ai/DeepSeek-V4.1-Flash', checkedAt: '2026-11-30' },
        source: 'https://huggingface.co/deepseek-ai/DeepSeek-V4.1-Flash'
    },
    'ds-v41f-1017': {
        version: 'DeepSeek-V4.1-Flash-1017',
        released: '2026-10-17',
        precision: 'FP4+FP8 混合（开源权重）',
        note: '1017 快照（项目开发能力增强），官方当前默认版',
        bench: { metric: 'DeepSWE v1.1', score: 77.0, unit: '%', source: 'https://huggingface.co/deepseek-ai/DeepSeek-V4.1-Flash-1017', checkedAt: '2026-11-30' },
        source: 'https://api-docs.deepseek.com/zh-cn/news/news261017/'
    },
    'ds-v41f-1214': {
        version: 'DeepSeek-V4.1-Flash-1214',
        released: '2026-12-14',
        precision: 'FP4+FP8 混合（开源权重）',
        note: '1214 快照，独立条目（不并入基础版行：版本列要显示真名、用量要能单独统计）；AIHOT 榜未收录、官方未公布该快照基准分，bench 留空不借别家分（借 1017 的 77 会让它压过 1017 实际 67.3，排序失真）',
        source: ''
    },

    // ── 智谱 GLM ──
    'glm-47-flash': {
        version: 'GLM-4.7-Flash',
        released: '2026-01-19',
        precision: '未公开',
        note: 'GLM-4.7 轻量 Flash 版，约 30B 级，面向 agentic coding',
        source: 'https://openrouter.ai/api/v1/models/z-ai/glm-4.7-flash/endpoints'
    },
    'glm-5': {
        version: 'GLM-5',
        released: '2026-02-11',
        precision: 'FP8',
        note: '744B 总参 / 40B 激活，5.x 系基座',
        source: 'https://docs.bigmodel.cn/cn/guide/models/text/glm-5'
    },
    'glm-50-turbo': {
        version: 'GLM-5.0-Turbo',
        released: '未查到',
        precision: '未查到',
        note: '渠道显示名；知识库无独立资料，按 GLM-5 家族处理，别和 GLM-5V-Turbo 混',
        source: ''
    },
    'glm-51': {
        version: 'GLM-5.1',
        released: '2026-04-07',
        precision: 'FP8',
        note: '长程编码能力强化版',
        source: 'https://openrouter.ai/api/v1/models/z-ai/glm-5.1/endpoints'
    },
    'glm-52': {
        version: 'GLM-5.2',
        released: '2026-06-16',
        precision: 'FP4 / FP8（按端点）',
        note: '1M 上下文；sft-harmony 变体未查到公开资料',
        source: 'https://docs.bigmodel.cn/cn/guide/models/text/glm-5.2'
    },
    'glm-53': {
        version: 'GLM-5.3',
        released: '2026-08-18',
        precision: 'FP4 / FP8（按端点）',
        note: '与 5.2 同基座、主要靠后训练区分；「-max」为推理档位非独立型号',
        source: 'https://docs.bigmodel.cn/cn/guide/models/text/glm-5.2'
    },
    'glm-53-flash': {
        version: 'GLM-5.3-Flash',
        released: '2026-08-26',
        precision: 'W8A8 混合（INT8/FP8/BF16）',
        note: '320B-A18B 原生多模态；FlashX 为高速档（约 200 tok/s，2026-09-18 上线），-legal 为法律向变体；「-max」为推理档位',
        bench: { metric: 'DeepSWE v1.1', score: 63.4, unit: '%', source: 'https://huggingface.co/zai-org/GLM-5.3-Flash', checkedAt: '2026-11-30' },
        source: 'https://docs.bigmodel.cn/cn/guide/models/vlm/glm-5.3-flash'
    },
    'glm-54': {
        version: 'GLM-5.4',
        released: '2026-11-23',
        precision: '未公开',
        note: '首款 Loop Transformer（28 层循环两轮），750B 级，原生视觉 1M 上下文；发布时仅 Coding Plan 开放',
        source: 'https://docs.bigmodel.cn/cn/guide/models/glm-5.4'
    },
    'glm-x-preview': {
        version: 'GLM-x-preview',
        released: '未查到',
        precision: '未查到',
        note: '智谱预览通道模型，非正式 5.4；公开资料未查到独立模型卡',
        source: ''
    },
    'glm-5v': {
        version: 'GLM-5V-Turbo',
        released: '2026-04-01',
        precision: 'FP8',
        note: '原生多模态（文/图/视频输入），面向视觉编程与 Agent',
        source: 'https://openrouter.ai/api/v1/models/z-ai/glm-5v-turbo/endpoints'
    },

    // ── 月之暗面 Kimi ──
    'kimi-k25': {
        version: 'Kimi-K2.5',
        released: '2026-01-29',
        precision: 'INT4（原生量化权重）',
        note: 'MoE 1T-A32B，256K 上下文；官方已停止此型号',
        source: 'https://huggingface.co/moonshotai/Kimi-K2.5'
    },
    'kimi-k26': {
        version: 'Kimi-K2.6',
        released: '2026-04-14',
        precision: 'INT4（原生量化权重）',
        note: 'MoE 1T-A32B，256K；官方已停新用户，2026-12 底全面下线',
        source: 'https://huggingface.co/moonshotai/Kimi-K2.6'
    },
    'kimi-k27c': {
        version: 'Kimi-K2.7-Code',
        released: '2026-06-11',
        precision: 'INT4（原生量化权重）',
        note: '基于 K2.6 的编码专用版，思考 token 约省 30%',
        source: 'https://huggingface.co/moonshotai/Kimi-K2.7-Code'
    },
    'kimi-k28p': {
        version: 'Kimi-K2.8-Preview',
        released: '未查到',
        precision: '未查到',
        note: '官方文档、HuggingFace、公开报道均未发现此型号',
        source: ''
    },
    'kimi-k3': {
        version: 'Kimi-K3',
        released: '2026-10-24',
        precision: 'MXFP4 权重 + MXFP8 激活（QAT）',
        note: 'MoE 2.8T-A104B，1M 上下文，896 专家激活 16；「-max」为推理档位',
        bench: { metric: 'DeepSWE', score: 67.5, unit: '%', source: 'https://huggingface.co/moonshotai/Kimi-K3', checkedAt: '2026-11-30' },
        source: 'https://huggingface.co/moonshotai/Kimi-K3'
    },
    'kimi-k31': {
        version: 'Kimi-K3.1-Pro',
        released: '2026-11',
        precision: 'MXFP4 权重 + MXFP8 激活（QAT）',
        note: '2.8T-A104B（官方称 3T 级）；highspeed 为提速版（同权重约 2-3 倍速）；「-max」为推理档位',
        source: 'https://platform.kimi.com/docs/'
    },
    'kimi-k32f': {
        version: 'Kimi-K3.2-Flash',
        released: '未查到',
        precision: '未查到',
        note: 'Kimi-K3.2 系列 Flash 档，独立成行（版本列显示真名、用量单独统计）',
        source: ''
    },

    // ── MiniMax ──
    'mm-m1': {
        version: 'MiniMax-M1-80k',
        released: '2025-06-16',
        precision: 'BF16',
        note: '456B-A45.9B 老款，40k/80k 两档 thinking budget',
        source: 'https://arxiv.org/abs/2506.13585'
    },
    'mm-m25': {
        version: 'MiniMax-M2.5',
        released: '2026-02-12',
        precision: 'FP8（E4M3）',
        note: '约 230B-A10B（与 M2 同架构）',
        source: 'https://www.minimax.io/blog/minimax-m25'
    },
    'mm-m27': {
        version: 'MiniMax-M2.7',
        released: '2026-03-18',
        precision: 'FP8（E4M3）',
        note: '约 230B-A10B（与 M2.5 同构）',
        source: 'https://www.minimax.io/blog/minimax-m27'
    },
    'mm-m3': {
        version: 'MiniMax-M3',
        released: '2026-06-01',
        precision: 'BF16（开源权重，另有 MXFP8 量化仓库）',
        note: '428B-A23B 原生多模态（文/图/视频输入），1M 上下文',
        source: 'https://www.minimax.io/blog/minimax-m3'
    },
    'mm-m31f': {
        version: 'MiniMax-M3.1-Flash',
        released: '2026-10-19',
        precision: 'MXFP8（8-bit QAT）',
        note: '428B-A23B；稀疏注意力 + DSpark 投机解码',
        bench: { metric: 'DeepSWE v1.1', score: 73.7, unit: '%', source: 'https://www.minimax.io/blog/minimax-m31f', checkedAt: '2026-11-30' },
        source: 'https://www.minimax.io/blog/minimax-m31f'
    },
    'mm-m4': {
        version: 'MiniMax-M4',
        released: '未查到',
        precision: '未查到',
        note: '渠道展示名，公开资料未查到独立模型卡；「-max」为推理档位',
        source: ''
    },
    'mm-h3': {
        version: 'MiniMax-H3',
        released: '2026-07-31',
        precision: 'BF16',
        note: '33B 稠密视频/音视频基座；「H3-Max」为社区变体非官方',
        source: 'https://www.minimax.io/blog/minimax-h3-family'
    },
    'mm-hailuo': {
        version: 'Hailuo-2.3',
        released: '未查到',
        precision: '未公开',
        note: '旧版视频模型，已被 H3 系取代',
        source: 'https://openrouter.ai/minimax/hailuo-2.3'
    },
    'mm-image': {
        version: 'Image（image-01）',
        released: '未查到',
        precision: '未公开',
        note: '官方图像线为 image-01/image-01-live，现役为 H3-Image（2026-11-11）',
        source: 'https://platform.minimax.io/docs/guides/models-intro'
    },

    // ── 阿里 Qwen ──
    'qw-35': {
        version: 'Qwen3.5',
        released: '2026-02',
        precision: '开源 BF16（另发 FP8、GPTQ-Int4）',
        note: '开源档 27B / 35B-A3B / 122B-A10B / 397B-A17B；plus = 397B 托管版（快照 2026-02-15）；3.5 代无 Max 档',
        source: 'https://huggingface.co/Qwen/Qwen3.5-397B-A17B'
    },
    'qw-36p': {
        version: 'Qwen3.6-Plus',
        released: '2026-04-02',
        precision: '未公开',
        note: '商用多模态，快照 qwen3.6-plus-2026-04-02',
        source: 'https://help.aliyun.com/zh/model-studio/qwen3-6-plus'
    },
    'qw-37': {
        version: 'Qwen3.7',
        released: '2026-05',
        precision: '未公开',
        note: 'Max = 闭源旗舰（05-20，06-08 快照增视觉）；Plus = 多模态（05-26）；另有 Flash（07-15）',
        source: 'https://help.aliyun.com/zh/model-studio/qwen3-7-max'
    },
    'qw-38-27b': {
        version: 'Qwen3.8-27B',
        released: '2026-08-05',
        precision: 'BF16（另发 FP8）',
        note: '开源稠密 27B',
        source: 'https://huggingface.co/Qwen/Qwen3.8-27B'
    },
    'qw-38-max': {
        version: 'Qwen3.8-Max',
        released: '2026-09-02',
        precision: '未公开（开源同代 BF16/FP8）',
        note: '2.4T-A95B 旗舰，视觉 + 1M 上下文（快照 qwen3.8-max-0902）；「-max-max」多出的 max 是推理档位',
        source: 'https://help.aliyun.com/zh/model-studio/qwen3-8-max'
    },
    'qw-38-flash': {
        version: 'Qwen3.8-Flash',
        released: '未查到',
        precision: '未公开',
        note: 'Flash-Next 商用托管版（基座约 180B：125B-A6B + 51B n-gram + 4B MTP）',
        source: 'https://www.qwencloud.com/models/qwen3.8-flash'
    },
    'qw-38-omni': {
        version: 'Qwen3.8-Omni-Flash',
        released: '未查到',
        precision: '未公开',
        note: '全模态商用版，基于 Flash-Next 架构',
        source: 'https://www.qwencloud.com/models/qwen3.8-omni-flash'
    },
    'qw-38fn': {
        version: 'Qwen3.8-Flash-Next',
        released: '2026-08-24',
        precision: 'BF16（另发 FP8）',
        note: '开源，Qwen3.8-Flash 的基座',
        source: 'https://huggingface.co/Qwen/Qwen3.8-Flash-Next'
    },
    'qw-4-max': {
        version: 'Qwen4-Max',
        released: '2026-11-16',
        precision: '未公开',
        note: '闭源旗舰，2.4T-A71B（媒体口径，官方未披露）',
        source: 'https://blog.csdn.net/aidoudoulong/article/details/170856391'
    },
    'qw-image-edit': {
        version: 'Qwen-Image-Edit',
        released: '2025-08-19',
        precision: 'BF16（开源权重）',
        note: '20B；2509 快照支持多图 + ControlNet，2511 快照融合社区 LoRA',
        source: 'https://qwenlm.github.io/blog/qwen-image-edit/'
    },

    // ── Anthropic Claude ──
    'cl-fable5': {
        version: 'Claude-Fable-5',
        released: '未查到',
        precision: '未公开',
        note: '旧版：官方直链已 404，现役为 Fable-5.2（2026-11-09）',
        source: 'https://anthropic.com/news'
    },
    'cl-fable51': {
        version: 'Claude-Fable-5.1',
        released: '未查到',
        precision: '未公开',
        note: '旧版：官方直链已 404，现役为 Fable-5.2（2026-11-09）',
        source: 'https://anthropic.com/news'
    },
    'cl-haiku55': {
        version: 'Claude-Haiku-5.5',
        released: '2026-10-07',
        precision: '未公开',
        note: 'kiro 后缀为 AWS Kiro 渠道分发，同权重',
        source: 'https://anthropic.com/claude-haiku-5-5'
    },
    'cl-opus55': {
        version: 'Claude-Opus-5.5',
        released: '2026-09-22',
        precision: '未公开',
        note: 'kiro 后缀为 AWS Kiro 渠道分发，同权重',
        source: 'https://anthropic.com/claude-opus-5-5'
    },
    'cl-sonnet55': {
        version: 'Claude-Sonnet-5.5',
        released: '2026-09-28',
        precision: '未公开',
        note: 'kiro 后缀为 AWS Kiro 渠道分发，同权重',
        source: 'https://anthropic.com/claude-sonnet-5-5'
    },
    'cl-opus5': {
        version: 'Claude-Opus-5',
        released: '未查到',
        precision: '未公开',
        note: '上一代 Opus（kiro 渠道分发），本轮调研未查到发布资料',
        source: ''
    },

    // ── OpenAI GPT ──
    'gpt-56': {
        version: 'GPT-5.6',
        released: '2026-07-09',
        precision: '未公开',
        note: 'Luna = 最快最便宜档，Sol = 旗舰档（同系另有 Terra 均衡档）',
        source: 'https://openai.com/index/gpt-5-6'
    },
    'gpt-6': {
        version: 'GPT-6',
        released: '未查到',
        precision: '未公开',
        note: 'Luna / Sol / Astra 三档同代，官方只写 rolling out 未给日历日期',
        source: 'https://openai.com/index/gpt-6-astra'
    },
    'gpt-61': {
        version: 'GPT-6.1-Sol',
        released: '2026 年内',
        precision: '未公开',
        note: 'Ultrafast 版公告称 coming days',
        source: 'https://openai.com/index/introducing-gpt-6-1-sol'
    },
    'gpt-62': {
        version: 'GPT-6.2',
        released: '2026-11-17（推定）',
        precision: '未公开',
        note: 'Sol / Astra；日期依据 6-Astra 页 2026-11-17 更新公告推定',
        source: 'https://openai.com/index/gpt-6-astra'
    },
    'gpt-image-2': {
        version: 'GPT-Image-2',
        released: '未查到',
        precision: '未公开',
        note: '官方 index 未见条目',
        source: ''
    },
    'gpt-image-25': {
        version: 'GPT-Image-2.5',
        released: '未查到',
        precision: '未公开',
        note: '官方 index 未见条目',
        source: ''
    },

    // ── Google Gemini ──
    'gm-25f': {
        version: 'Gemini-2.5-Flash',
        released: '未查到',
        precision: '未公开',
        note: 'nothinking = 关闭思考的档位后缀；旧款',
        source: ''
    },
    'gm-3f': {
        version: 'Gemini-3-Flash',
        released: '未查到',
        precision: '未公开',
        note: '官方模型页已不列 3.x（只剩 4 系），疑似已下架旧版',
        source: 'https://deepmind.google/models'
    },
    'gm-3proimg': {
        version: 'Gemini-3-Pro-Image',
        released: '未查到',
        precision: '未公开',
        note: '官方模型页已不列 3.x，疑似已下架旧版',
        source: 'https://deepmind.google/models'
    },
    'gm-31fl': {
        version: 'Gemini-3.1-Flash-Lite',
        released: '未查到',
        precision: '未公开',
        note: '官方模型页已不列 3.x，疑似已下架旧版',
        source: 'https://deepmind.google/models'
    },
    'gm-31pro': {
        version: 'Gemini-3.1-Pro',
        released: '未查到',
        precision: '未公开',
        note: '仅官方客户证言提及，官方模型页未列',
        source: 'https://deepmind.google/models/gemini'
    },
    'gm-35f': {
        version: 'Gemini-3.5-Flash',
        released: '未查到',
        precision: '未公开',
        note: '未出现在官方模型页',
        source: 'https://deepmind.google/models'
    },
    'gm-4argon': {
        version: 'Gemini-4-Argon',
        released: '2026-09',
        precision: '未公开',
        note: '4 系代号档，2026-10 有更新（定位/安全/机器人方向）',
        source: 'https://deepmind.google/models/gemini'
    },
    'gm-4carbon': {
        version: 'Gemini-4-Carbon',
        released: '2026-10',
        precision: '未公开',
        note: '4 系代号档，2026-11 开放可用',
        source: 'https://deepmind.google/models/gemini'
    },
    'gm-4hydrogen': {
        version: 'Gemini-4-Hydrogen',
        released: '2026-11',
        precision: '未公开',
        note: '4 系代号档，与 4-Neon 同月',
        source: 'https://deepmind.google/models/gemini'
    },
    'gm-nanobanana': {
        version: 'Nano-Banana-2.1',
        released: '未查到',
        precision: '未公开',
        note: '官方只列 Nano Banana / Gemini Image，无 2.1 版号',
        source: 'https://deepmind.google/models'
    },

    // ── 字节豆包 ──
    'db-20': {
        version: 'Doubao-Seed-2.0',
        released: '未查到',
        precision: '未公开',
        note: 'lite / pro / code 档；ID 尾 260215 = 2026-02-15 日期戳（无页面可交叉验证）',
        source: 'https://seed.bytedance.com'
    },
    'db-21pro': {
        version: 'Doubao-Seed-2.1-Pro',
        released: '未查到',
        precision: '未公开',
        note: '官方确认 2.1 有 Pro / Turbo 两尺寸；260628 / 260915 为日期戳',
        source: 'https://research.doubao.com/zh/seed2_1'
    },
    'db-21turbo': {
        version: 'Doubao-Seed-2.1-Turbo',
        released: '未查到',
        precision: '未公开',
        note: '2.1 提速档；Trae 定价页点名参与折扣',
        source: 'https://research.doubao.com/zh/seed2_1'
    },
    'db-evolving': {
        version: 'Doubao-Seed-Evolving',
        released: '未查到',
        precision: '未公开',
        note: '进化版，公开资料未查到规格',
        source: 'https://seed.bytedance.com'
    },
    'db-code': {
        version: 'Doubao-Seed-Code',
        released: '未查到',
        precision: '未公开',
        note: 'Trae 定价页点名参与折扣',
        source: 'https://seed.bytedance.com'
    },
    'db-sr5': {
        version: 'Seedream-5',
        released: '未查到',
        precision: '未公开',
        note: '旧版：官网现役 Seedream 5.5（2026-11-09）；lite 为同代轻量',
        source: 'https://seed.bytedance.com'
    },
    'db-sr55': {
        version: 'Seedream-5.5',
        released: '2026-11-09',
        precision: '未公开',
        note: '现役图像生成',
        source: 'https://seed.bytedance.com'
    },
    'db-sa20': {
        version: 'Seedance-2.0',
        released: '未查到',
        precision: '未公开',
        note: '旧版：官网现役 Seedance 2.5；fast 为快档',
        source: 'https://seed.bytedance.com'
    },
    'db-sa25': {
        version: 'Seedance-2.5',
        released: '2026-11-16',
        precision: '未公开',
        note: '现役视频生成（同日发布 Seed Audio 1.0）',
        source: 'https://seed.bytedance.com'
    },
    'db-lite7b': {
        version: 'Seed-Lite-7B',
        released: '未查到',
        precision: '未查到',
        note: '轻量 7B，公开资料未查到',
        source: ''
    },
    'db-image': {
        version: 'Doubao-Image',
        released: '未查到',
        precision: '未公开',
        note: '豆包图像线',
        source: ''
    },

    // ── 其他厂商 ──
    'ernie-51': {
        version: 'ERNIE-5.1',
        released: '未查到',
        precision: '未公开',
        note: '百度文心新一代，本轮调研未查到发布资料',
        source: ''
    },
    'ernie-45': {
        version: 'ERNIE-4.5（开源系列）',
        released: '未查到',
        precision: '未查到',
        note: '0.3B / 21B-A3B / 300B-A47B / VL-28B-A3B 开源 PT 档',
        source: ''
    },
    'hy3': {
        version: 'Hunyuan-3（hy3）',
        released: '未查到',
        precision: '未查到',
        note: '腾讯混元 3 代，本轮调研未查到资料',
        source: ''
    },
    'hy4': {
        version: 'Hunyuan-4（hy4）',
        released: '未查到',
        precision: '未查到',
        note: '腾讯混元 4 代；Flash 为提速档',
        source: ''
    },
    'hy-image': {
        version: 'Hunyuan-Image-3.5',
        released: '未查到',
        precision: '未查到',
        note: '混元图像 3.5 preview',
        source: ''
    },
    'mimo-26': {
        version: 'MiMo-v2.6',
        released: '未查到',
        precision: '未查到',
        note: '小米 MiMo；flash / pro 双档（max 为推理档位）',
        source: ''
    },
    'longcat-20': {
        version: 'LongCat-2.0',
        released: '2026-07-28',
        precision: '未公开（1.6T 总参 / 约 48B 激活）',
        note: '美团 LongCat；Flash-Lite 为轻量档',
        source: 'https://tech.meituan.com/2026/07/28/CatPaw-LongCat.html'
    },
    'longcat-25': {
        version: 'LongCat-2.5',
        released: '未查到',
        precision: '未查到',
        note: '仅官网站内推荐标题提及，正文无规格',
        source: 'https://catpaw.meituan.com/'
    },
    'lumen': {
        version: 'Lumen-Alpha',
        released: '未查到',
        precision: '未查到',
        note: 'flash 为提速档，全网未查到资料',
        source: ''
    },
    'ling-31f': {
        version: 'Ling-3.1-Flash',
        released: '未查到',
        precision: '未查到',
        note: '按命名推断属蚂蚁百灵系，未查到资料',
        source: ''
    },
    'sn-68': {
        version: 'SenseNova-6.8',
        released: '未查到',
        precision: '未公开',
        note: '商汤日日新；官网当前在列 6.8 Flash / U1.6 Lite / U1 Pro',
        source: 'https://www.sensenova.cn/'
    },
    'sn-u15': {
        version: 'SenseNova-U1.5-Lite',
        released: '未查到',
        precision: '未公开',
        note: '官网现役为 U1.6 Lite / U1 Pro，本型号疑似旧款',
        source: 'https://www.sensenova.cn/'
    },
    'spark-x26': {
        version: 'Spark-X2.6',
        released: '未查到',
        precision: '未查到',
        note: '按命名推断为讯飞星火 X2.6，未查到资料',
        source: ''
    },
    'step': {
        version: 'Step（阶跃）',
        released: '未查到',
        precision: '未查到',
        note: '3.5-Flash / 3.7-Flash / 5-Preview 三档；max 为推理档位',
        source: ''
    },
    'tianfu': {
        version: 'Tianfu-T1',
        released: '未查到',
        precision: '未查到',
        note: '35B-A3B 档 ID 尾 20260811 为日期戳',
        source: ''
    },
    'openpangu-21': {
        version: 'OpenPangu-2.1-Pro',
        released: '未查到',
        precision: '未查到',
        note: '华为盘古开源系，未查到资料',
        source: ''
    },
    'raccoon-work': {
        version: 'Raccoon-Work',
        released: '未查到',
        precision: '未查到',
        note: '商汤小浣熊 Work 系；哈希后缀为应用内版本戳（260817 为日期戳）',
        source: 'https://xiaohuanxiong.com/'
    },
    'nemotron-35': {
        version: 'Nemotron-3.5',
        released: '未查到',
        precision: '未查到',
        note: 'NVIDIA 开源系；lightning-free / super-vl 为档位',
        source: ''
    },
    'internvl-35': {
        version: 'InternVL-3.5',
        released: '未查到',
        precision: '未查到',
        note: '上海AI实验室书生多模态，241B-A28B 开源',
        source: ''
    },
    'intern-s1': {
        version: 'Intern-S1',
        released: '未查到',
        precision: '未查到',
        note: '书生系；mini 为轻量档',
        source: ''
    },
    'intern-s2': {
        version: 'Intern-S2-Preview',
        released: '未查到',
        precision: '未查到',
        note: '书生系预览版',
        source: ''
    },
    'xiyan-sql': {
        version: 'XiYanSQL-QwenCoder-32B',
        released: '2412 = 2024-12 / 2504 = 2025-04 快照',
        precision: '未查到',
        note: '阿里熙玥 Text2SQL 模型',
        source: ''
    },
    'mistral-2407': {
        version: 'Mistral-Large-Instruct-2407',
        released: '未查到（2407 为 2024-07 命名惯例）',
        precision: '未查到',
        note: 'Mistral 老款',
        source: ''
    },
    'judger': {
        version: 'CompassJudger-1-32B',
        released: '未查到',
        precision: '未查到',
        note: 'OpenCompass 评测裁判模型',
        source: ''
    },
    'nex-n25': {
        version: 'Nex-N2.5',
        released: '未查到',
        precision: '未查到',
        note: 'mini / pro 双档，未查到资料',
        source: ''
    },
    'speedai-s1': {
        version: 'SpeedAI-S1-35B-A3B',
        released: '未查到',
        precision: '未查到',
        note: 'speedai.com（科搭 Codar 同主体）',
        source: ''
    },
    'xing-41': {
        version: 'Xing4.1-Preview',
        released: '未查到',
        precision: '未查到',
        note: '按命名推断为讯飞星辰系，未查到资料',
        source: ''
    },
    'antangelmed': {
        version: 'AntAngelMed',
        released: '未查到',
        precision: '未查到',
        note: 'MedAIBase 组织发布，推断为蚂蚁医疗向，未查到资料',
        source: ''
    },
    'dumate-image': {
        version: 'DuMate-Image-2.2',
        released: '未查到',
        precision: '未查到',
        note: '百度搭子图像线，无公开资料',
        source: ''
    },
    'codar-c1': {
        version: 'Codar-C1',
        released: '未查到',
        precision: '未查到',
        note: '科搭自有编号（ID 尾 20261121 为日期戳），无公开模型卡',
        source: 'https://codar.speedai.com/'
    },
    'ea-29b': {
        version: 'EA-29B-A4B',
        released: '未查到',
        precision: '未查到',
        note: 'early-access 渠道内部编号，未查到资料',
        source: ''
    }
};

// 厂牌归属表：条目键 → 模型厂商短名（「精度判定」列点名用，如 GLM官方（智谱））
const VENDORS = {
    'ds-v4f': 'DeepSeek',
    'ds-v4f-0731': 'DeepSeek',
    'ds-v4p': 'DeepSeek',
    'ds-v4p-0813': 'DeepSeek',
    'ds-v41f': 'DeepSeek',
    'ds-v41f-1017': 'DeepSeek',
    'ds-v41f-1214': 'DeepSeek',
    'glm-47-flash': 'GLM',
    'glm-5': 'GLM',
    'glm-50-turbo': 'GLM',
    'glm-51': 'GLM',
    'glm-52': 'GLM',
    'glm-53': 'GLM',
    'glm-53-flash': 'GLM',
    'glm-54': 'GLM',
    'glm-x-preview': 'GLM',
    'glm-5v': 'GLM',
    'kimi-k25': 'Kimi',
    'kimi-k26': 'Kimi',
    'kimi-k27c': 'Kimi',
    'kimi-k28p': 'Kimi',
    'kimi-k3': 'Kimi',
    'kimi-k31': 'Kimi',
    'kimi-k32f': 'Kimi',
    'mm-m1': 'MiniMax',
    'mm-m25': 'MiniMax',
    'mm-m27': 'MiniMax',
    'mm-m3': 'MiniMax',
    'mm-m31f': 'MiniMax',
    'mm-m4': 'MiniMax',
    'mm-h3': 'MiniMax',
    'mm-hailuo': 'MiniMax',
    'mm-image': 'MiniMax',
    'qw-35': 'Qwen',
    'qw-36p': 'Qwen',
    'qw-37': 'Qwen',
    'qw-38-27b': 'Qwen',
    'qw-38-max': 'Qwen',
    'qw-38-flash': 'Qwen',
    'qw-38-omni': 'Qwen',
    'qw-38fn': 'Qwen',
    'qw-4-max': 'Qwen',
    'qw-image-edit': 'Qwen',
    'cl-fable5': 'Claude',
    'cl-fable51': 'Claude',
    'cl-haiku55': 'Claude',
    'cl-opus55': 'Claude',
    'cl-sonnet55': 'Claude',
    'cl-opus5': 'Claude',
    'gpt-56': 'GPT',
    'gpt-6': 'GPT',
    'gpt-61': 'GPT',
    'gpt-62': 'GPT',
    'gpt-image-2': 'GPT',
    'gpt-image-25': 'GPT',
    'gm-25f': 'Gemini',
    'gm-3f': 'Gemini',
    'gm-3proimg': 'Gemini',
    'gm-31fl': 'Gemini',
    'gm-31pro': 'Gemini',
    'gm-35f': 'Gemini',
    'gm-4argon': 'Gemini',
    'gm-4carbon': 'Gemini',
    'gm-4hydrogen': 'Gemini',
    'gm-nanobanana': 'Gemini',
    'db-20': '豆包',
    'db-21pro': '豆包',
    'db-21turbo': '豆包',
    'db-evolving': '豆包',
    'db-code': '豆包',
    'db-sr5': '豆包',
    'db-sr55': '豆包',
    'db-sa20': '豆包',
    'db-sa25': '豆包',
    'db-lite7b': '豆包',
    'db-image': '豆包',
    'ernie-51': '文心',
    'ernie-45': '文心',
    'hy3': '混元',
    'hy4': '混元',
    'hy-image': '混元',
    'mimo-26': 'MiMo',
    'longcat-20': 'LongCat',
    'longcat-25': 'LongCat',
    'lumen': 'Lumen',
    'ling-31f': 'Ling',
    'sn-68': 'SenseNova',
    'sn-u15': 'SenseNova',
    'spark-x26': '星火',
    'step': 'Step',
    'tianfu': '天府',
    'openpangu-21': '盘古',
    'raccoon-work': '小浣熊',
    'nemotron-35': 'Nemotron',
    'internvl-35': '书生',
    'intern-s1': '书生',
    'intern-s2': '书生',
    'xiyan-sql': '熙玥',
    'mistral-2407': 'Mistral',
    'judger': 'Judger',
    'nex-n25': 'Nex',
    'speedai-s1': 'SpeedAI',
    'xing-41': '星辰',
    'antangelmed': 'AntAngelMed',
    'dumate-image': 'DuMate',
    'codar-c1': 'Codar',
    'ea-29b': 'EA'
};

/**
 * 精度档：按厂牌官方口径把模型归成四档，回答「是不是满血」。
 *   - 原版：厂牌发布的原版权重格式（BF16 / FP16 / FP8 / FP4 / MXFP*），官方就这么发；
 *   - 官方量化：厂牌额外提供的整数位宽 / 权重量化版（INT4 / INT8 / W8A8 / AWQ / GPTQ）；
 *   - 轻量档：小参数 / 加速型号（Flash / Turbo / Lite / highspeed），不是旗舰完整权重；
 *   - 未公开：知识库查不到精度口径，不硬猜。
 * 轻量档优先于量化档：Flash 系常同时是官方量化，页面只显示一档，悬停看精度原文。
 */
export function weightClassOf(meta, vendor = '') {
    if (!meta) {
        return '未公开';
    }
    const version = String(meta.version ?? '');
    const precision = String(meta.precision ?? '');
    // DeepSeek 的 -flash 是主力型号命名（V4.1-Flash 是旗舰），不算轻量档
    const lightByFlash = /Flash/i.test(version) && vendor !== 'DeepSeek';
    if (lightByFlash || /Turbo|Lite|highspeed/i.test(version)) {
        return '轻量档';
    }
    if (/INT4|INT8|W8A8|AWQ|GPTQ/.test(precision)) {
        return '官方量化';
    }
    if (/BF16|FP16|FP8|FP4|MXFP/.test(precision)) {
        return '原版';
    }
    return '未公开';
}

// 给条目补上厂牌归属（查不到归属留空串，展示层回退到通用写法）；key = 条目键，模型评分配置按键匹配
function withVendor(entry, key) {
    // VENDORS 是普通对象：原型键（constructor / toString）会命中原型上的函数，必须 hasOwn 判
    const vendor = Object.prototype.hasOwnProperty.call(VENDORS, key) ? VENDORS[key] : '';
    return { ...entry, key, vendor, weight: weightClassOf(entry, vendor) };
}

// 厂牌 → 主体中文名（只收录有把握的，查无中文名的不硬凑，主行只写 XX官方）
const COMPANY = {
    DeepSeek: '深度求索',
    GLM: '智谱',
    Kimi: '月之暗面',
    MiniMax: '稀宇科技',
    Qwen: '阿里',
    GPT: 'OpenAI',
    Gemini: 'Google',
    Claude: 'Anthropic',
    Mistral: 'Mistral AI',
    Nemotron: 'NVIDIA',
    豆包: '字节跳动',
    文心: '百度',
    混元: '腾讯',
    星火: '科大讯飞',
    MiMo: '小米',
    SenseNova: '商汤',
    小浣熊: '商汤',
    LongCat: '美团',
    Step: '阶跃星辰',
    书生: '上海AI实验室',
    盘古: '华为'
};

/**
 * 权重判定成立时的主行点名：厂牌官方（GLM官方（智谱））；
 * 查无中文名的主体只写 XX官方，不硬凑。
 */
export function officialLabel(vendor) {
    const name = COMPANY[vendor] ?? '';
    if (!name) {
        return `${vendor}官方`;
    }
    return `${vendor}官方（${name}）`;
}

// 精确匹配表：归一化后的完整 ID → 条目键（优先级高于前缀表）
const EXACT_MAP = {
    // DeepSeek：API 名与变体别名
    'deepseek-flash': 'ds-v41f',
    'deepseek-v41-flash': 'ds-v41f',
    'deepseek-v4-1-flash': 'ds-v41f',
    'deepseek-v4-1-flash-1017': 'ds-v41f-1017',
    'deepseek-v4-1-flash-261017': 'ds-v41f-1017',
    'deepseek-v4-1-flash-1214': 'ds-v41f-1214',
    'deepseek-v4-1-flash-1214-max': 'ds-v41f-1214',
    'deepseek-v4-flash-1017': 'ds-v41f-1017',
    'deepseek-v4-flash-0731': 'ds-v4f-0731',
    'deepseek-v4-flash-vision-exp': 'ds-v4f',
    'deepseek-v4-pro-ga-260813': 'ds-v4p-0813',
    // GLM：历史写法别名
    'glm-53': 'glm-53',
    'glm-53-flash': 'glm-53-flash',
    'glm5-3-flash': 'glm-53-flash',
    'glm-5-0-turbo': 'glm-50-turbo',
    'glm-5-turbo': 'glm-50-turbo',
    // Kimi：无点写法
    'kimi-k31': 'kimi-k31',
    'kimi-k2-5': 'kimi-k25',
    'kimi-k2-6': 'kimi-k26',
    // Kimi Code 订阅端点（api.kimi.com/coding/v1）的官方模型 id（归一后按无点写法）
    'k3-2-flash': 'kimi-k32f',
    'k3': 'kimi-k3',
    'k3-256k': 'kimi-k3',
    'k3-1-pro': 'kimi-k31',
    'k3-1-pro-highspeed': 'kimi-k31',
    'kimi-for-coding': 'kimi-k28p',
    'kimi-for-coding-highspeed': 'kimi-k27c',
    // MiniMax：老款
    'minimax-m1-80k': 'mm-m1',
    'minimax-m2-5': 'mm-m25',
    'minimax-m2-7': 'mm-m27',
    'minimax-hailuo-2-3': 'mm-hailuo',
    'minimax-image': 'mm-image',
    // Qwen：带点/不带点混写
    'qwen-3-5': 'qw-35',
    'qwen3-5-plus': 'qw-35',
    'qwen-3-6-plus': 'qw-36p',
    'qwen3-6-plus': 'qw-36p',
    'qwen-3-7-max': 'qw-37',
    'qwen-3-7-plus': 'qw-37',
    'qwen3-7-max': 'qw-37',
    'qwen3-7-plus': 'qw-37',
    'qwen3-8-27b': 'qw-38-27b',
    'qwen3-8-flash-next': 'qw-38fn',
    'qwen3-8-omni-flash': 'qw-38-omni',
    'qwen38-flash': 'qw-38-flash',
    'qwen-image-edit': 'qw-image-edit',
    // Claude：旧版 Fable 直连 ID 与 kiro 渠道的上一代 Opus
    'claude-fable-5': 'cl-fable5',
    'claude-fable-5-1': 'cl-fable51',
    'claude-opus-5-kiro': 'cl-opus5',
    // GPT / Gemini：虚拟档名
    'gpt-6-luna': 'gpt-6',
    'gpt-6-sol': 'gpt-6',
    'gpt-6-astra': 'gpt-6',
    'gemini-2-5-flash-nothinking': 'gm-25f',
    'gemini-nano-banana-2-1': 'gm-nanobanana',
    // 豆包与其他
    'seed-lite-7b': 'db-lite7b',
    'doubao-image': 'db-image',
    'ernie-5-1': 'ernie-51',
    'hy3': 'hy3',
    'hy3-x': 'hy3',
    'hy4': 'hy4',
    'hy4std': 'hy4',
    'hy4free': 'hy4',
    'hy4flash': 'hy4',
    'hy4flash-free': 'hy4',
    'hy4-preview': 'hy4',
    'hy4-preview-f': 'hy4',
    'hy4preview-exp2': 'hy4',
    'step-5': 'step',
    'longcat-2-0': 'longcat-20',
    'longcat-2-5': 'longcat-25',
    'ling-3-1-flash': 'ling-31f',
    'sensenova-u1-5-lite': 'sn-u15',
    'spark-x2-6': 'spark-x26',
    'openpangu-2-1-pro': 'openpangu-21',
    'speedai-s1-35b-a3b': 'speedai-s1',
    'xing4-1-preview': 'xing-41',
    'antangelmed': 'antangelmed',
    'dumate-image2-2': 'dumate-image',
    'ea-29b-a4b': 'ea-29b'
};

// 前缀匹配表：归一化后按前缀命中 → 条目键（初始化时按前缀长度降序，长的优先）
const PREFIX_MAP = {
    'deepseek-v4-flash': 'ds-v4f',
    'deepseek-v4-pro': 'ds-v4p',
    'deepseek-v4-1-flash': 'ds-v41f',
    'glm-4-7-flash': 'glm-47-flash',
    'glm-5v-turbo': 'glm-5v',
    'glm-x-preview': 'glm-x-preview',
    'glm-5-3-flashx': 'glm-53-flash',
    'glm-5-3-flash': 'glm-53-flash',
    'glm-5-3': 'glm-53',
    'glm-5-4': 'glm-54',
    'glm-5-2': 'glm-52',
    'glm-5-1': 'glm-51',
    'glm-5': 'glm-5',
    'kimi-k3-1-pro': 'kimi-k31',
    'kimi-k3-2-flash': 'kimi-k32f',
    'kimi-k3': 'kimi-k3',
    'kimi-k2-7': 'kimi-k27c',
    'kimi-k2-8': 'kimi-k28p',
    'minimax-m3-1-flash': 'mm-m31f',
    'minimax-m3': 'mm-m3',
    'minimax-m4': 'mm-m4',
    'minimax-h3': 'mm-h3',
    'qwen3-8-flash': 'qw-38-flash',
    'qwen3-8-max': 'qw-38-max',
    'qwen3-5': 'qw-35',
    'qwen4-max': 'qw-4-max',
    'claude-haiku-5-5': 'cl-haiku55',
    'claude-opus-5-5': 'cl-opus55',
    'claude-sonnet-5-5': 'cl-sonnet55',
    'gpt-5-6': 'gpt-56',
    'gpt-6-2': 'gpt-62',
    'gpt-6-1': 'gpt-61',
    'gpt-image-2-5': 'gpt-image-25',
    'gpt-image-2': 'gpt-image-2',
    'gemini-3-1-flash-lite': 'gm-31fl',
    'gemini-3-pro-image': 'gm-3proimg',
    'gemini-3-5-flash': 'gm-35f',
    'gemini-3-flash': 'gm-3f',
    'gemini-3-1-pro': 'gm-31pro',
    'gemini-4-argon': 'gm-4argon',
    'gemini-4-carbon': 'gm-4carbon',
    'gemini-4-hydrogen': 'gm-4hydrogen',
    'doubao-seed-2-1-pro': 'db-21pro',
    'doubao-seed-2-1-turbo': 'db-21turbo',
    'doubao-seed-2-0': 'db-20',
    'doubao-seed-evolving': 'db-evolving',
    'doubao-seed-code': 'db-code',
    'doubao-seedream-5-5': 'db-sr55',
    'doubao-seedream-5': 'db-sr5',
    'seedance-2-0': 'db-sa20',
    'seedance-2-5': 'db-sa25',
    'ernie-4-5': 'ernie-45',
    'hy4-flash': 'hy4',
    'hy-image': 'hy-image',
    'mimo-v2-6': 'mimo-26',
    'longcat-flash-lite': 'longcat-20',
    'lumen-alpha': 'lumen',
    'sensenova-6-8': 'sn-68',
    'step-5-preview': 'step',
    'step-3-7-flash': 'step',
    'step-3-5-flash': 'step',
    'tianfu-t1': 'tianfu',
    'raccoon': 'raccoon-work',
    'nemotron-3-5': 'nemotron-35',
    'internvl3-5': 'internvl-35',
    'intern-s2': 'intern-s2',
    'intern-s1': 'intern-s1',
    'xiyan-sql': 'xiyan-sql',
    'xiyansql': 'xiyan-sql',
    'mistral-large': 'mistral-2407',
    'compassjudger': 'judger',
    'nex-n2-5': 'nex-n25',
    'codar-c1': 'codar-c1'
};

// 前缀按长度降序，保证更具体的前缀先命中（image-2-5 先于 image-2、opus-5-5 先于 opus-5）
const PREFIX_RULES = Object.entries(PREFIX_MAP).sort((a, b) => b[0].length - a[0].length);

/**
 * 归一化模型 ID：去组织路径（org/model）、渠道私有前缀，分隔符统一成短横线。
 * 例：person-deepseek-v4-1-flash-261017 → deepseek-v4-1-flash-261017；
 * 　　BaiZhiCloud/monkeycode-basic/glm-5.3-flash → glm-5-3-flash；
 * 　　OpenGVLab/InternVL3_5-241B-A28B → internvl3-5-241b-a28b。
 */
export function normalizeModelId(id) {
    let text = String(id ?? '').trim().toLowerCase();
    if (!text) {
        return '';
    }
    // 组织路径只留最后一段（支持 org/sub/model 两层前缀）
    const slash = text.lastIndexOf('/');
    if (slash >= 0) {
        text = text.slice(slash + 1);
    }
    // 渠道私有前缀只剥一层
    for (const prefix of STRIP_PREFIXES) {
        if (text.startsWith(prefix)) {
            text = text.slice(prefix.length);
            break;
        }
    }
    return text.replace(/[._]/g, '-');
}

/**
 * 按模型 ID 查知识库：精确别名优先，其次最长前缀；查不到返回 null（展示层显示「—」，不硬猜）。
 * 返回条目带 vendor 厂牌归属（DeepSeek / GLM / Kimi…），供「精度判定」列点名官方归属。
 */
export function lookupModelMeta(id) {
    const normalized = normalizeModelId(id);
    if (!normalized) {
        return null;
    }
    // 用 hasOwn 判存在：EXACT_MAP 是普通对象，normalized 取 'constructor' / 'toString' 这类
    // 原型键时 EXACT_MAP[normalized] 会返回原型上的函数（truthy），随后函数被当成条目键
    // 一路带进 resolveModelGroup 的 key（实测 group.key 变成 Object 函数），归类 / 评分全乱。
    const exactKey = Object.prototype.hasOwnProperty.call(EXACT_MAP, normalized)
        ? EXACT_MAP[normalized]
        : '';
    if (exactKey) {
        return withVendor(ENTRIES[exactKey], exactKey);
    }
    for (const [prefix, key] of PREFIX_RULES) {
        if (normalized.startsWith(prefix)) {
            return withVendor(ENTRIES[key], key);
        }
    }
    return null;
}

/**
 * 归类映射解析（架构师配置的 modelAliases 优先于内置知识库的猜测）：
 *   - 键 = 「provider|归一化模型 id」（同 modelTiers 形状，但用途是归类不是档位），
 *     同一个模型在不同渠道可以各归各的行；provider 写 * = 通配所有渠道；
 *   - 命中顺序：精确渠道条 > 通配条 > 内置猜法；
 *   - 值 = 归属行键：知识库条目键（如 ds-v41f-1017）= 并入那一行；
 *     任意其他 id（含模型自己的归一 id）= 独立成行，只认条目键精确命中、不再前缀猜（权威分如实「无」）。
 *   - 没配归类 = 内置猜法兜底：知识库认得出（精确别名或前缀命中）就并入那条目键家族行；
 *     认不出才按归一 id 独立成行（2026-12-01 修订：原「一律独立成行」会把认得出的成员甩成
 *     独立行、与页面「按知识库条目归家族」的口径打架，改为认得出就归组；要单独算分的成员
 *     用「改归属」显式压回独立行，覆盖机制不变）。
 * 返回 { key, meta }：key = 最终归属行键（模型评分 / 家族归组都用它），meta = 该行上的知识库条目（可为 null）。
 */
export function resolveModelGroup(provider, model, aliases = {}) {
    const normalized = normalizeModelId(model);
    if (!normalized) {
        return { key: '', meta: null };
    }
    const map = aliases && typeof aliases === 'object' && !Array.isArray(aliases) ? aliases : {};
    // 归类表按裸渠道 id 存（如 raccoon|模型）；池成员的 provider 常是复合键 accessId::channelId
    // （如 agent2api::raccoon），复合键进来要先还原成裸渠道 id，否则精确归类永远拼不上，
    // 只剩 *|模型 通配条生效。
    let rawChannel = String(provider ?? '').trim();
    const compositeSep = rawChannel.lastIndexOf('::');
    if (compositeSep >= 0) {
        rawChannel = rawChannel.slice(compositeSep + 2).trim();
    }
    const channel = rawChannel.toLowerCase();
    const exact = channel ? String(map[`${channel}|${normalized}`] ?? '').trim() : '';
    if (exact) {
        return aliasResolved(exact);
    }
    // 通配条 *|模型：一条管所有渠道；精确条优先于通配
    const wildcard = String(map[`*|${normalized}`] ?? '').trim();
    if (wildcard) {
        return aliasResolved(wildcard);
    }
    // 没配归类：知识库认得出就并入家族行（模型评分 / 精度判定跟着条目键走），认不出才独立成行
    const meta = lookupModelMeta(normalized);
    if (meta) {
        return { key: meta.key, meta };
    }
    return { key: normalized, meta: null };
}

/** 归类命中：架构师断言生效，只认知识库条目键精确命中，不回退前缀猜测。 */
function aliasResolved(target) {
    // hasOwn 判存在：ENTRIES 是普通对象，target 取 'constructor' 这类原型键会命中原型函数
    const meta = Object.prototype.hasOwnProperty.call(ENTRIES, target)
        ? withVendor(ENTRIES[target], target)
        : null;
    return { key: target, meta };
}
